import { expect, it, vi } from 'vitest'
import { createExpoAccountsClient } from '../src/browser/accounts-expo.js'
import { openDb } from '../src/index.js'
import { notesApp, ORIGIN } from './accounts-fixture.js'

const device = () => {
  const saved = new Map<string, string>()
  return {
    getItemAsync: async (key: string) => saved.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => { saved.set(key, value) },
    deleteItemAsync: async (key: string) => { saved.delete(key) },
  }
}

it('uses the native sheet, handles cancellation and sends only a completed result', async () => {
  const requests: unknown[] = []
  const client = createExpoAccountsClient({
    url: ORIGIN, storage: device(),
    apple: { signInAsync: async () => ({ identityToken: 'apple-test' }) },
    google: { signIn: async () => ({ type: 'success', data: { idToken: 'google-test' } }) },
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/api/account')) return Response.json({ needs: [] })
      requests.push(JSON.parse(String(init?.body)))
      return Response.json({}, { headers: { 'set-auth-token': 'test' } })
    },
  })
  for (const provider of ['apple', 'google'] as const) {
    await client.signInWith(provider)
    expect(requests.at(-1)).toMatchObject({ provider, idToken: { token: provider + '-test' } })
  }
  const send = vi.fn()
  const cancelled = createExpoAccountsClient({ url: ORIGIN, storage: device(), fetchImpl: send,
    google: { signIn: async () => ({ type: 'cancelled' }) },
    apple: { signInAsync: async () => { throw Object.assign(new Error(), { code: 'ERR_REQUEST_CANCELED' }) } },
  })
  for (const provider of ['apple', 'google'] as const) await expect(cancelled.signInWith(provider)).rejects.toMatchObject({ reason: 'cancelled' })
  expect(send).not.toHaveBeenCalled()
})

it('keeps the session across restarts, exports a note and clears storage on deletion', async () => {
  const at = await notesApp(await openDb(':memory:'))
  const storage = device()
  const start = () => createExpoAccountsClient({ url: ORIGIN, storage, fetchImpl: async (url, init) => at.app.request(String(url), init) })
  const client = start()
  const email = 'reader@example.com'
  await client.sendCode(email)
  await client.verify(email, at.codeTo(email))
  const saved = await client.fetch('/api/notes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'From Expo' }) })
  expect(saved.status).toBe(201)
  const again = start()
  expect((await again.load()).status).toBe('signedIn')
  const requested = await again.startExport()
  await at.accounts.work()
  const download = await again.fetch('/api/account/exports/' + requested.id + '/file')
  expect(await download.text()).toContain('From Expo')
  await again.deleteAccount()
  expect((await start().load()).status).toBe('signedOut')
})
