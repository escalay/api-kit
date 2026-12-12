import { expect, it } from 'vitest'
import { databaseProvider, switchesRepo, testDb } from '../../src/index.js'

it('replaces an alias atomically on D1 and resolves catalogs wider than a statement', async () => {
  const db = await testDb()
  const provider = databaseProvider(db)
  const context = { targetingKey: 'key:person' }
  const names = { oldNames: { current: ['legacy'] } }
  await provider.write!({ key: 'legacy', scope: context.targetingKey, on: false, by: 'owner' })
  const keys = [...Array.from({ length: 150 }, (_, i) => 'option-' + i), 'current']
  expect((await provider.resolve(keys, context, names)).current?.value).toBe(false)
  await provider.write!({ key: 'current', scope: context.targetingKey, on: true, by: 'owner' }, names)
  expect((await provider.resolve(keys, context, names)).current?.value).toBe(true)
  expect(await switchesRepo(db).all()).toMatchObject([{ key: 'current', scope: context.targetingKey, on: true }])
})
