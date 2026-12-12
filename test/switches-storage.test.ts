import { DatabaseSync } from 'node:sqlite'
import { sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { databaseProvider, defineFeatures, openDb, switches, switchesRepo, testDb } from '../src/index.js'

it('keeps the previous override if a renamed switch cannot be stored atomically', async () => {
  const db = await testDb()
  const provider = databaseProvider(db)
  const previous = { key: 'before', scope: 'everyone', on: false, by: 'owner' }
  await provider.write!(previous)
  await db.run(sql.raw("create trigger fail_alias before delete on feature_switches begin select raise(abort, 'cannot delete'); end"))
  const names = { oldNames: { after: ['before'] } }
  await expect(provider.write!({ ...previous, key: 'after', on: true }, names)).rejects.toThrow()
  expect(await switchesRepo(db).all()).toMatchObject([{ key: 'before', on: false }])
  expect((await provider.resolve(['after'], {}, { ...names, fresh: true })).after?.value).toBe(false)
})

it('checks only the caller and the features that can affect a gate, including old names', async () => {
  const sqlite = new DatabaseSync(':memory:')
  const reads: string[] = []
  const prepare = sqlite.prepare.bind(sqlite)
  sqlite.prepare = ((text: string) => {
    if (text.startsWith('select') && text.includes('feature_switches')) reads.push(text)
    return prepare(text)
  }) as typeof sqlite.prepare
  const provider = databaseProvider(await openDb(sqlite))
  const catalog = defineFeatures({
    mail: { title: 'Send', description: 'Sends mail.', renamedFrom: ['send'] },
    digest: { title: 'Digest', description: 'News.', needs: ['mail'] },
    unrelated: { title: 'Other', description: 'Unrelated.' },
  })
  const flags = switches({ catalog, providers: [provider] })
  await provider.write!({ key: 'send', scope: 'key:a', on: false, by: 'owner' })
  expect(await flags.isOn('digest', { targetingKey: 'key:a' })).toBe(false)
  expect(await flags.isOn('digest', { targetingKey: 'key:a' })).toBe(false)
  expect(reads).toHaveLength(1)
  expect(reads[0]).toMatch(/"scope" in \(\?, \?\).*"key" in \(\?, \?, \?\)/)
  expect(await flags.isOn('digest', { targetingKey: 'key:b' })).toBe(true)
  expect(await flags.isOn('digest', { targetingKey: 'key:a' }, { fresh: true })).toBe(false)
  expect(reads).toHaveLength(3)
  sqlite.close()
})
